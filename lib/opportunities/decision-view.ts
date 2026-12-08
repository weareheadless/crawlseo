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

  return {
    action: proposal?.action ?? text(decision.change) ?? text(decision.action),
    successMeasure:
      proposal?.expectedOutcome ??
      text(success.measure) ??
      text(decision.successMeasure) ??
      text(decision.expectedOutcome),
    rationale: text(decision.rationale) ?? proposal?.whyNow ?? text(decision.whyNow),
    pageUrl: absoluteUrl(proposal?.target.url) ?? canonical.pageUrl ?? absoluteUrl(target.url),
    newPage: proposal
      ? proposal.target.newAsset
      : typeof target.newAsset === "boolean"
        ? target.newAsset
        : canonical.newPage,
  };
}
