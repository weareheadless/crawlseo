/**
 * What a stored recommendation says to do, read from every shape it has been written in.
 *
 * Three producers have written `Opportunity.recommendationDecision` over the life of the
 * board, and they agree on the same three things under different names:
 *
 *   - the phase3 topic-map proposal (`schemaVersion: "phase3-v1"`): `action`,
 *     `expectedOutcome`, `target.url`, `target.newAsset`;
 *   - the canonical assessment (`lib/recommendation/contracts.ts`, written by the reassess
 *     lane): `change`, `success.measure`, `targets[].pageUrl`, `targets[].role`;
 *   - the older content packet: `action`, `expectedOutcome`, `target.url`.
 *
 * A reader that knows only one of them reports "no action" for the other two, which is how a
 * customer ends up looking at a board of ideas none of which says what to change. This is the
 * one place that knows all three; the board, the work brief and the platform projection all
 * read it from here so they cannot drift apart again.
 *
 * Nothing is inferred: a field is null when no producer recorded it.
 */
import { parseOpportunityProposal } from "@/lib/funnel/proposal";

export type DecisionView = {
  /** What to change, in the producer's own words. */
  action: string | null;
  /** How the change will be judged. */
  successMeasure: string | null;
  /** Why this, why now. */
  rationale: string | null;
  /** The page the work is about, existing or proposed. */
  pageUrl: string | null;
  /** True only when the producer said the work creates the page. */
  newPage: boolean | null;
};

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function absoluteUrl(value: unknown): string | null {
  const candidate = text(value);
  if (!candidate) return null;
  try {
    const parsed = new URL(candidate);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.href : null;
  } catch {
    return null;
  }
}

function normalized(value: unknown): string | null {
  return typeof value === "string" && value.trim()
    ? value.trim().toLowerCase().replace(/[\s-]+/g, "_")
    : null;
}

function blockedByCritique(value: unknown): boolean {
  if (typeof value === "string") {
    const verdict = normalized(value);
    return verdict === "revise" || verdict === "drop";
  }
  const verdict = normalized(record(value).verdict);
  return verdict === "revise" || verdict === "drop";
}

/**
 * Whether the stored decision authorises executable work.
 *
 * This is a contract check on explicit markers only: an unresolved critique
 * verdict, a non-actionable readiness, an investigation/maintenance disposition,
 * or a named investigation. It never judges the prose. A row whose decision is
 * not executable may still expose its page and rationale; its action and
 * success measure are withheld so neither the board nor a work brief can hand
 * an executor an instruction the decision did not authorise.
 */
export function decisionExecutable(recommendationDecision: unknown, scoreInputs?: unknown): boolean {
  // The legacy compatibility index duplicates the same decision markers under
  // `scoreInputs.worth`; a stored investigation or monitor there is just as
  // explicit as one on the decision itself.
  if (scoreInputs && typeof scoreInputs === "object" && !Array.isArray(scoreInputs)) {
    const worth = record(record(scoreInputs).worth);
    if (blockedByCritique(worth.critique)) return false;
    const worthReadiness = normalized(worth.readiness);
    if (worthReadiness !== null && worthReadiness !== "actionable") return false;
    const worthIntervention = normalized(worth.intervention);
    if (
      worthIntervention === "investigate" ||
      worthIntervention === "maintain" ||
      worthIntervention === "monitor" ||
      worthIntervention === "no_action" ||
      worthIntervention === "none"
    ) {
      return false;
    }
    const worthDisposition = normalized(worth.disposition);
    if (worthDisposition !== null && worthDisposition !== "implement") return false;
  }
  if (!recommendationDecision || typeof recommendationDecision !== "object" || Array.isArray(recommendationDecision)) {
    return true;
  }
  const decision = record(recommendationDecision);

  // Phase3 and legacy proposals: drop/revise is an unresolved critique, and a
  // needs_investigation (including `kind: "business"`) proposal is not an edit.
  if (blockedByCritique(decision.critique)) return false;
  const readiness = normalized(decision.readiness);
  if (readiness !== null && readiness !== "actionable") return false;
  if (normalized(decision.kind) === "business" || normalized(decision.kind) === "investigation") return false;

  // Canonical assessment: maintain is maintenance/monitoring, investigate is a
  // bounded question, and a non-null investigation object names that question.
  const intervention = decision.intervention;
  if (typeof intervention === "string") {
    const value = normalized(intervention);
    if (value === "investigate" || value === "maintain" || value === "monitor" || value === "no_action" || value === "none") {
      return false;
    }
  } else if (intervention && typeof intervention === "object" && !Array.isArray(intervention)) {
    const disposition = normalized(record(intervention).disposition);
    if (disposition !== null && disposition !== "implement") return false;
  }
  if (decision.investigation !== undefined && decision.investigation !== null && decision.investigation !== false) {
    return false;
  }

  // A monthly intervention (or any future producer) can state its disposition
  // directly: only `implement` authorises executable work.
  const disposition = normalized(decision.disposition);
  if (disposition !== null && disposition !== "implement") return false;

  return true;
}

/** The page to work on and measure. A linking page is not the asset being created. */
export function taskTarget(plan: unknown): { pageUrl: string | null; newAsset: boolean } {
  const value = record(plan);
  const single = record(value.target);
  const targets = Array.isArray(value.targets) ? value.targets.map(record) : [];
  const asset = targets.find((row) => row.role === "new_asset");
  const update = targets.find((row) => row.role === "update");
  const newAsset = single.newAsset === true || !!asset || value.intervention === "create_asset";
  const pages = Array.isArray(value.targetPages) ? value.targetPages.map(text).find(Boolean) : null;
  const pageUrl = newAsset
    ? text(asset?.pageUrl) ?? text(single.url) ?? pages
    : text(single.url) ?? text((update ?? targets[0])?.pageUrl) ?? pages;
  return { pageUrl: pageUrl ?? null, newAsset };
}

/** The canonical assessment's targets, as a page and whether it is new. */
export function canonicalTarget(recommendationDecision: unknown): { pageUrl: string | null; newPage: boolean | null } {
  const targets = record(recommendationDecision).targets;
  if (!Array.isArray(targets) || targets.length === 0) return { pageUrl: null, newPage: null };
  const rows = targets.map(record);
  // An existing page wins over the page the work creates: the update is what the reader can
  // open today, and the new asset is what it points at.
  const existing = rows.find((row) => row.role !== "new_asset" && absoluteUrl(row.pageUrl));
  const any = rows.find((row) => absoluteUrl(row.pageUrl));
  return {
    pageUrl: absoluteUrl(existing?.pageUrl) ?? absoluteUrl(any?.pageUrl),
    newPage: rows.some((row) => row.role === "new_asset") ? true : null,
  };
}

export function decisionView(recommendationDecision: unknown): DecisionView {
  const decision = record(recommendationDecision);
  const proposal = parseOpportunityProposal(recommendationDecision);
  const target = record(decision.target);
  const success = record(decision.success);
  const canonical = canonicalTarget(recommendationDecision);

  // This is the raw reading for readers that need the stored proposal beside
  // its critique (the monthly analyst and the audit). The board, work brief,
  // platform projection and `decisionReady` check `decisionExecutable` before
  // exposing an action as executable.
  return {
    action: proposal?.action ?? text(decision.change) ?? text(decision.action),
    successMeasure:
      proposal?.expectedOutcome ??
      text(success.measure) ??
      text(decision.successMeasure) ??
      text(decision.expectedOutcome) ??
      text(decision.measure),
    rationale: text(decision.rationale) ?? proposal?.whyNow ?? text(decision.whyNow),
    pageUrl: absoluteUrl(proposal?.target.url) ?? canonical.pageUrl ?? absoluteUrl(target.url),
    newPage: proposal
      ? proposal.target.newAsset
      : typeof target.newAsset === "boolean"
        ? target.newAsset
        : canonical.newPage,
  };
}
