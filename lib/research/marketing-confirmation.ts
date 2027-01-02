import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { historyStore, projectPlan, type History } from "./marketing-cycle";
import { strategyView } from "./marketing-runtime";
import { directorProposal } from "./opportunity-review";

const text = z.string().refine(value => value.trim().length > 0);
const id = text.refine(value => value === value.trim());
const ordinal = z.number().int().nonnegative();
const positive = z.number().int().positive();
const scopeSchema = z.object({ business: id, project: id, site: id }).strict();
const ownerScope = scopeSchema.extend({ owner: id });
const context = z.object({ contextRevision: ordinal, storyRevision: ordinal });

// Reuse the strict director submission contract. Evidence provenance was checked
// by the original review; this checks shape without reopening its sources.
const proposalSchema = directorProposal.refine(p => p.sources.some(source => source !== "context"));

const proposalSelection = z.object({
  historyVersion: positive, previousRevision: ordinal, opportunity: id, recommendationRevision: positive,
  cycle: id, proposalIndex: ordinal, objective: text, proposal: proposalSchema, metric: text,
});
const selection = proposalSelection.extend({ unit: text });
export const marketingConfirmationCommandSchema = selection.extend(context.shape).extend({
  decisionId: id, designationId: id, actorId: id, scope: scopeSchema, revision: positive, reason: text,
}).strict();
export const marketingConfirmationAuthoritySchema = context.extend({
  scope: ownerScope, decisionId: id, designationId: id, planRevision: positive,
  // The persisted-pin adapter always supplies this; older standalone callers
  // still record and replay their exact organization-less authority.
  organizationId: id.optional(),
}).strict();
export const marketingProposalPinSchema = selection.extend(context.shape).extend({ scope: ownerScope, designationId: id }).strict();
const pinRequest = context.extend({ opportunity: id, unit: text, designationId: id }).strict();

export type MarketingConfirmationCommand = z.infer<typeof marketingConfirmationCommandSchema>;
export type MarketingConfirmationAuthority = z.infer<typeof marketingConfirmationAuthoritySchema>;
export type MarketingProposalPin = z.infer<typeof marketingProposalPinSchema>;
export type MarketingConfirmationRecord = {
  command: MarketingConfirmationCommand;
  authority: MarketingConfirmationAuthority;
};

/** Shared by both private adapters so issuance and confirmation select the same director review. */
export function reviewedMarketingSelection(history: History, scope: MarketingProposalPin["scope"], version: number,
  opportunity: string, expectedOwnerContextDigest?: string) {
  const view = strategyView(history, scope);
  const matches = view.items.filter(item => item.id === opportunity);
  const [item] = matches;
  if (view.status !== "reviewed" || matches.length !== 1 || item.status !== "proposed" ||
      item.planRevision !== view.planRevision || item.proposalIndex == null)
    throw Error("Current reviewed proposal required");

  // strategyView chooses the last visible match for display. Confirmation also
  // needs a unique original and no later decision retiring that recommendation.
  const cycles = history.cycles.filter(c => c.key === item.cycle ||
    c.decision.decisions.some(d => d.id === opportunity && d.previousRevision + 1 >= item.revision));
  const [cycle] = cycles;
  if (cycles.length !== 1) throw Error("Ambiguous review cycle");
  if (cycle.ownerContextDigest !== expectedOwnerContextDigest ||
      (expectedOwnerContextDigest !== undefined && cycle.affectedOnly !== false))
    throw Error("Original cycle does not match the current owner context binding");
  const decisions = cycle.decision.decisions.filter(d => d.id === opportunity || d.proposalIndex === item.proposalIndex);
  const [decision] = decisions;
  if (decisions.length !== 1 || decision.id !== opportunity || !["continue", "change"].includes(decision.disposition) ||
      decision.previousRevision + 1 !== item.revision || decision.proposalIndex !== item.proposalIndex ||
      !isDeepStrictEqual(decision.dependsOn, item.dependsOn) ||
      !isDeepStrictEqual(z.object({ strategy: z.unknown() }).parse(cycle.output).strategy, cycle.decision))
    throw Error("Ambiguous reviewed proposal");

  const proposal = proposalSchema.parse(item.proposal);
  const selected = proposalSelection.parse({
    historyVersion: version, previousRevision: view.planRevision, opportunity, recommendationRevision: item.revision,
    cycle: item.cycle, proposalIndex: item.proposalIndex, objective: item.objective, proposal, metric: proposal.measure,
  });
  return { selected, item, evidence: cycle.evidence ?? [] };
}

/** Read-only, local trusted adapter. Pin this before WAH records its decision.
 * The caller supplies the designation, context/story revisions and reviewed unit;
 * CrawlSEO's director does not record them. Keep this pin private and unchanged. */
export function pinMarketingProposal(root: string, rawScope: unknown, rawRequest: unknown): MarketingProposalPin {
  const scope = ownerScope.parse(rawScope);
  const { contextRevision, storyRevision, opportunity, unit, designationId } = pinRequest.parse(rawRequest);
  const { history, version } = historyStore(root, scope).load();
  if (!history) throw Error("Missing team");
  return { scope, contextRevision, storyRevision, designationId,
    ...reviewedMarketingSelection(history, scope, version, opportunity).selected, unit };
}

function projection(command: MarketingConfirmationCommand) {
  const { revision, previousRevision, opportunity, recommendationRevision, proposalIndex, objective, metric, unit } = command;
  return { revision, previousRevision, opportunity, recommendationRevision, proposalIndex, objective, metric, unit };
}

export function hasExactMarketingConfirmation(history: History, version: number, record: MarketingConfirmationRecord) {
  // A business plan revision can belong to only one decision, even if the
  // projected fields happen to be identical for two different decisions.
  const matches = history.privateConfirmations?.filter(r => r.command.decisionId === record.command.decisionId ||
    r.command.revision === record.command.revision) ?? [];
  if (!matches.length) return false;
  const plans = history.acceptedPlans?.filter(p => p.revision === record.command.revision);
  if (matches.length !== 1 || !isDeepStrictEqual(matches[0], record) || version <= record.command.historyVersion ||
      history.team.planRevision < record.command.revision || plans?.length !== 1 ||
      !isDeepStrictEqual(plans[0], projection(record.command)))
    throw Error("Conflicting confirmation");
  return true;
}

/** Only a trusted local caller may supply authority and the pre-decision pin.
 * Neither is inferred from the command. A replay is a receipt, not new authority. */
export function confirmMarketingPlan(root: string, rawAuthority: unknown, rawCommand: unknown, originalPin?: MarketingProposalPin,
  expectedOwnerContextDigest?: string) {
  const { organizationId, ...baseAuthority } = marketingConfirmationAuthoritySchema.parse(rawAuthority);
  const authority = organizationId === undefined ? baseAuthority : { ...baseAuthority, organizationId };
  const command = marketingConfirmationCommandSchema.parse(rawCommand);
  const { owner, ...scope } = authority.scope;
  const { actorId, decisionId, designationId, contextRevision, storyRevision, revision, scope: commandScope } = command;
  const selected = selection.parse(command);
  if (!isDeepStrictEqual(scope, commandScope) || owner !== actorId || authority.decisionId !== decisionId ||
      authority.designationId !== designationId || authority.contextRevision !== contextRevision ||
      authority.storyRevision !== storyRevision || authority.planRevision !== revision ||
      revision !== selected.previousRevision + 1 || selected.metric !== selected.proposal.measure)
    throw Error("Confirmation does not match authority or proposal measure");

  const store = historyStore(root, authority.scope);
  const { version, history } = store.load();
  if (!history) throw Error("Missing team");
  const record = { command, authority };
  const receipt = { decisionId, planRevision: revision, historyVersion: command.historyVersion + 1 };
  if (hasExactMarketingConfirmation(history, version, record)) return { state: "replay" as const, receipt };

  const { scope: pinnedScope, contextRevision: pinnedContext, storyRevision: pinnedStory,
    designationId: pinnedDesignation, ...pinnedSelection } = marketingProposalPinSchema.parse(originalPin);
  if (!isDeepStrictEqual(authority.scope, pinnedScope) || pinnedContext !== contextRevision ||
      pinnedStory !== storyRevision || pinnedDesignation !== designationId || version !== command.historyVersion ||
      !isDeepStrictEqual(pinnedSelection, selected) ||
      !isDeepStrictEqual({
        ...reviewedMarketingSelection(history, authority.scope, version, selected.opportunity, expectedOwnerContextDigest).selected,
        unit: pinnedSelection.unit,
      }, selected))
    throw Error("Stale or mismatched confirmation pin");

  if (projectPlan(history, authority.scope, projection(command)) !== "recorded") throw Error("Plan was already projected");
  (history.privateConfirmations ??= []).push(record);
  try {
    store.commit(version, history);
  } catch (error) {
    // A concurrent success can be acknowledged only from its durable private
    // receipt. Do not re-project on the new head or turn legacy rows into receipts.
    const latest = store.load();
    if (latest.version > version && latest.history && hasExactMarketingConfirmation(latest.history, latest.version, record))
      return { state: "replay" as const, receipt };
    throw error;
  }
  return { state: "recorded" as const, receipt };
}
