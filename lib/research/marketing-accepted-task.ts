import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import {
  hasExactMarketingConfirmation, marketingConfirmationAuthoritySchema, marketingConfirmationCommandSchema,
} from "./marketing-confirmation";
import { historyStore } from "./marketing-cycle";
import { marketingReviewAuthoritySchema, resolveMarketingOwnerContext } from "./marketing-owner-context";
import { originalMarketingReview } from "./marketing-review-pin";
import { strategyView } from "./marketing-runtime";
import {
  MarketingAcceptedTaskError, marketingAcceptedTaskStore, type MarketingAcceptedTaskInput,
} from "./marketing-accepted-task-store";

const id = z.string().min(1).refine(value => value === value.trim());
const lookup = marketingReviewAuthoritySchema.pick({ scope: true }).extend({
  decisionId: id, taskId: id, actionId: id, actionRevision: z.number().int().min(1).max(2147483647),
});
const acknowledged = z.strictObject({
  command: marketingConfirmationCommandSchema,
  authority: marketingConfirmationAuthoritySchema.extend({ organizationId: id }),
  acknowledgedAt: z.iso.datetime(),
  context: z.unknown(),
});
type Lookup = z.infer<typeof lookup>;
type Acceptance = Omit<MarketingAcceptedTaskInput, "binding"> &
  Pick<MarketingAcceptedTaskInput["binding"], "taskSnapshot" | "actionSnapshot">;
type Sources = {
  // Only return an acknowledged WAH decision with live, current authority and
  // current owner context from independently resolved storage, or return null.
  readAcknowledgedDecision: (scope: Readonly<Lookup["scope"]>, decisionId: string) => Promise<unknown>;
  // Read an explicit, still-effective acceptance made by the authorized task
  // operator for this exact decision, including the independently proven
  // Opportunity/Task/ResearchAction relationship and the content accepted.
  readTaskAcceptance: (selector: Readonly<Lookup>) => Promise<(Acceptance & { decisionId: string }) | null>;
};

function requireCurrent(condition: unknown): asserts condition {
  if (!condition) throw new MarketingAcceptedTaskError("not_current");
}

/** Private coordination only. The independent adapters are trusted and aren't
 * wired to WAH, production routes, or legacy task producers. */
export function marketingAcceptedTasks(root: string, db: Parameters<typeof marketingAcceptedTaskStore>[0], sources: Sources) {
  const store = marketingAcceptedTaskStore(db);
  async function decision(selector: Lookup) {
    const result = acknowledged.parse(await sources.readAcknowledgedDecision(selector.scope, selector.decisionId));
    const { command, authority } = result;
    const ownerContext = await resolveMarketingOwnerContext(() => result.context, selector.scope);
    const current = ownerContext.authority;
    requireCurrent(command.decisionId === selector.decisionId && command.decisionId === authority.decisionId &&
      isDeepStrictEqual(command.scope, selector.scope) &&
      isDeepStrictEqual(authority.scope, { ...selector.scope, owner: current.owner.actorId }) &&
      command.actorId === current.owner.actorId && authority.organizationId === current.owner.organizationId &&
      command.designationId === current.owner.designationId && authority.designationId === command.designationId &&
      command.contextRevision === current.contextRevision && authority.contextRevision === current.contextRevision &&
      command.storyRevision === current.storyRevision && authority.storyRevision === current.storyRevision &&
      command.revision === current.planRevision && authority.planRevision === current.planRevision &&
      command.previousRevision + 1 === command.revision && Date.parse(result.acknowledgedAt) <= Date.now());
    return { confirmation: { command, authority }, acknowledgedAt: result.acknowledgedAt,
      digest: ownerContext.digestAtPlanRevision(command.previousRevision) };
  }

  function historyBinding({ confirmation, digest }: Awaited<ReturnType<typeof decision>>) {
    const { command, authority } = confirmation;
    const versions = historyStore(root, authority.scope);
    const { version, history } = versions.load();
    const confirmedVersion = command.historyVersion + 1;
    requireCurrent(history && version >= confirmedVersion && history.team.planRevision === command.revision &&
      !history.reviewAttempt && hasExactMarketingConfirmation(history, version, confirmation) &&
      hasExactMarketingConfirmation(versions.readVersion(confirmedVersion), confirmedVersion, confirmation));
    const prior = versions.readVersion(command.historyVersion);
    const { actorId, designationId, scope, contextRevision, storyRevision, unit } = command;
    const { selected, snapshot } = originalMarketingReview(prior, {
      scope, owner: { actorId, designationId, organizationId: authority.organizationId },
      contextRevision, storyRevision, opportunity: command.opportunity,
      historyVersion: command.historyVersion, planRevision: command.previousRevision,
    }, digest);
    const items = strategyView(history, authority.scope).items.filter(item => item.id === command.opportunity);
    const originalCycle = prior.cycles.find(cycle => cycle.key === command.cycle);
    const matchingCycles = history.cycles.filter(cycle => cycle.key === command.cycle ||
      cycle.decision.decisions.some(item => item.id === command.opportunity &&
        item.previousRevision + 1 >= command.recommendationRevision));
    requireCurrent(isDeepStrictEqual(selected, {
      historyVersion: command.historyVersion, previousRevision: command.previousRevision,
      opportunity: command.opportunity, recommendationRevision: command.recommendationRevision,
      cycle: command.cycle, proposalIndex: command.proposalIndex, objective: command.objective,
      proposal: command.proposal, metric: command.metric,
    }) && matchingCycles.length === 1 &&
      isDeepStrictEqual(matchingCycles[0], originalCycle) && items.length === 1 &&
      items[0].status === "accepted" && items[0].revision === command.recommendationRevision);
    return { confirmedVersion, contextDigest: digest, unit, original: {
      ...snapshot.item, evidence: snapshot.evidence, owner: snapshot.owner,
    } };
  }

  async function validate(selector: Lookup) {
    Object.freeze(selector.scope);
    Object.freeze(selector);
    const first = await decision(selector);
    const before = historyBinding(first);
    const acceptance = structuredClone(await sources.readTaskAcceptance(selector));
    const acknowledgedTime = Date.parse(first.acknowledgedAt);
    const acceptedTime = Date.parse(acceptance?.acceptedAt ?? "");
    requireCurrent(acceptance && acceptance.decisionId === selector.decisionId &&
      isDeepStrictEqual(acceptance.scope, selector.scope) && acceptance.taskId === selector.taskId &&
      acceptance.actionId === selector.actionId && acceptance.actionRevision === selector.actionRevision &&
      acceptedTime <= Date.now() && (acceptedTime > acknowledgedTime || (acceptedTime === acknowledgedTime &&
        !/\.\d{3}\d*[1-9]\d*Z$/.test(first.acknowledgedAt))));
    requireCurrent(isDeepStrictEqual(acceptance, await sources.readTaskAcceptance(selector)));
    const final = await decision(selector);
    const binding = historyBinding(final);
    requireCurrent(isDeepStrictEqual(first, final) && isDeepStrictEqual(before, binding));
    const { scope, acceptanceId, acceptedBy, acceptedAt, workspaceId, siteRef, opportunityId, taskId, actionId,
      actionRevision, taskSnapshot, actionSnapshot } = acceptance;
    return { scope, acceptanceId, acceptedBy, acceptedAt, workspaceId, siteRef, opportunityId, taskId, actionId,
      actionRevision, binding: { confirmation: final.confirmation,
      historyBinding: JSON.parse(JSON.stringify(binding)), taskSnapshot, actionSnapshot } };
  }

  return {
    async record(input: unknown) {
      return store.record(await validate(lookup.parse(input)));
    },
    async read(scope: Lookup["scope"], taskId: string) {
      try {
        const saved = await store.read(scope, taskId);
        if (!saved) return null;
        const { actionId, actionRevision, binding } = saved;
        const current = await validate(lookup.parse({ scope, taskId, actionId, actionRevision,
          decisionId: binding.confirmation.command.decisionId }));
        if (!isDeepStrictEqual(current, saved)) return null;
        return isDeepStrictEqual(saved, await store.read(scope, taskId)) ? saved : null;
      } catch {
        return null;
      }
    },
  };
}
