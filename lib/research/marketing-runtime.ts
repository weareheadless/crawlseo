import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { captureDigest, historyStore, observe, projectPlan, reconsider, reviewCycle, type History } from "./marketing-cycle";
import { needsReview, newTeam, requestFact, type Scope } from "./marketing-team";
import { collections, optionalSources, type Snapshot } from "./opportunity-session";
import { ownerContextKey, resolveMarketingOwnerContext, type MarketingOwnerContextSource } from "./marketing-owner-context";

/** Read the current revision of each item, including across partial reviews.
 * Only WAH can authorize work. Never recover a priority from a superseded proposal. */
export function strategyView(history: History, mapping: Scope) {
  const { team, cycles, reviewAttempt } = history;
  if (!isDeepStrictEqual(mapping, team.scope)) throw Error("Wrong strategy scope");
  const latest = cycles.at(-1);
  const full = cycles.findLast(c => !c.affectedOnly);
  const direction = full?.decision;
  const investigations = full && Object.entries(full.reports).map(([role, report]) => ({
    role, notes: report.notes, findings: report.findings.map(({ observation, implication, uncertainty, sources }) =>
      ({ observation, implication, uncertainty, sources })),
  }));
  const items = team.recommendations.map(item => {
    const cycle = cycles.findLast(c => c.decision.decisions.some(d =>
      d.id === item.id && d.previousRevision + 1 === item.revision));
    const d = cycle?.decision.decisions.find(d => d.id === item.id);
    const pending = team.reviews.some(r => r.opportunity === item.id && r.state === "pending");
    const accepted = history.acceptedPlans?.some(p => p.revision === team.planRevision &&
      p.opportunity === item.id && p.recommendationRevision === item.revision);
    const status = pending ? "pending" : reviewAttempt ? "stale" : !d ? "unreviewed" :
      accepted ? "accepted" : cycle?.planRevision !== team.planRevision ? "stale" :
      d.disposition === "hold" ? "hold" : needsReview(team, item) ? "conditional" : "proposed";
    const proposal = cycle && d && d.proposalIndex !== null && ["conditional", "proposed"].includes(status)
      ? z.object({ opportunities: z.array(z.unknown()) }).parse(cycle.output).opportunities[d.proposalIndex] : null;
    // A shared original is evidence of overlap, never an endorsement.
    const sources = new Set(proposal ? z.object({ sources: z.array(z.string()) }).parse(proposal).sources : []);
    const contributors = Object.entries(cycle?.reports ?? {}).filter(([, report]) =>
      report.findings.some(f => f.sources.some(s => s !== "context" && sources.has(s)))).map(([role]) => role);
    // A partial review can have a different objective from the last full strategy.
    return { ...item, status, cutoff: cycle?.cutoff, cycle: cycle?.key, objective: cycle?.decision.objective,
      planRevision: cycle?.planRevision, proposalIndex: proposal ? d?.proposalIndex : null, proposal, contributors };
  });
  const questions = team.questions.filter(q => q.status === "open").map(q => ({
    ...q, requests: q.requests.filter(r => items.some(i =>
      i.id === r.opportunity && i.revision === r.opportunityRevision && i.dependsOn.includes(r.fact))),
  })).filter(q => q.requests.length);
  const visible = new Set([full?.key, ...items.map(item => item.cycle)]);
  const evidence = cycles.filter(c => visible.has(c.key)).flatMap(c =>
    (c.evidence ?? []).map(e => ({ ...e, cycle: c.key })));
  return structuredClone({
    scope: mapping, planRevision: team.planRevision, cutoff: latest?.cutoff,
    status: reviewAttempt?.state ?? (items.some(i => i.status === "pending") ? "pending" : latest ? "reviewed" : "unreviewed"),
    strategy: direction && { objective: direction.objective, audience: direction.audience,
      offer: direction.offer, channels: direction.channels, rationale: direction.rationale,
      measure: direction.measure, window: direction.window, continuity: direction.continuity, cutoff: full?.cutoff },
    items, questions, investigations, investigationCycle: full?.key, evidence,
    acceptedPlans: history.acceptedPlans ?? [], outcomes: history.outcomes, thisMonth: [],
  });
}

/** Trusted local adapter. Scope is supplied independently of the snapshot and
 * every incoming event. All writers use the same versioned history. */
export function marketingRuntime(root: string, mapping: Scope, record: (event: object) => void,
  infer?: Parameters<typeof reviewCycle>[4], loadCurrentContext?: MarketingOwnerContextSource) {
  const scope = structuredClone(mapping);
  const store = historyStore(root, scope);
  function current() {
    const { version, history } = store.load();
    if (!history) throw Error("Missing team");
    return { version, history };
  }
  function checkSnapshot(snapshot: Snapshot) {
    const brief = z.object({ projectId: z.literal(scope.project), siteId: z.literal(scope.site) });
    const { cutoff, priorReviews } = z.object({ brief, cutoff: z.string().datetime(),
      priorReviews: z.array(brief.extend({ cutoff: z.string().datetime() })).optional() }).parse(snapshot.context);
    if (priorReviews?.some(r => Date.parse(r.cutoff) > Date.parse(cutoff))) throw Error("Future review");
    return cutoff;
  }
  async function run(key: string, snapshot: Snapshot, bound = false) {
    if (bound) snapshot = structuredClone(snapshot);
    const cutoff = checkSnapshot(snapshot);
    if (bound && (Object.hasOwn(snapshot, ownerContextKey) || Object.hasOwn(snapshot.context, ownerContextKey) ||
        Object.hasOwn(snapshot.context.brief as object, ownerContextKey) ||
        (snapshot.context.priorReviews as object[] | undefined)?.some(r => Object.hasOwn(r, ownerContextKey))))
      throw Error("Reserved owner context in research snapshot");
    const { version, history } = current();
    const inputDigest = captureDigest(snapshot);
    async function resolveContext() {
      if (!loadCurrentContext || scope.owner === null) throw Error("Owner context source and designated owner required");
      const { owner, ...site } = scope;
      const context = await resolveMarketingOwnerContext(loadCurrentContext, site);
      if (context.authority.owner.actorId !== owner || context.authority.planRevision !== history.team.planRevision)
        throw Error("Owner context does not match owner or current plan");
      return context;
    }
    const context = bound ? await resolveContext() : undefined;
    if (bound && store.load().version !== version) throw Error("Review head changed during owner context resolution");
    const ownerContextDigest = context?.digest;
    const prior = history.cycles.find(c => c.key === key);
    if (!key.trim() || key.startsWith("facts:") || (prior && (prior.inputDigest !== inputDigest ||
        prior.ownerContextDigest !== ownerContextDigest || (bound && prior.affectedOnly !== false))))
      throw Error("Invalid or conflicting cycle key");
    if (prior) return "replay";
    const attempt = history.reviewAttempt;
    if ((attempt?.key === key && (attempt.inputDigest !== inputDigest || attempt.ownerContextDigest !== ownerContextDigest)) ||
        Date.parse(cutoff) < Date.parse(attempt?.cutoff ?? cutoff) ||
        Date.parse(cutoff) < Date.parse(history.cycles.at(-1)?.cutoff ?? cutoff))
      throw Error("Conflicting or stale snapshot");
    const binding = context ? { ownerContextDigest: context.digest } : {};
    history.reviewAttempt = { key, cutoff, inputDigest, ...binding, state: "running" };
    store.commit(version, history);
    try {
      if (context) {
        // The ordinary capture can include project-wide material about sibling
        // sites. Only WAH supplies the story and fact context for this review.
        delete snapshot.context.story;
        delete snapshot.context.storyScope;
        delete snapshot.context.knowledgeScope;
        const brief = snapshot.context.brief as Record<string, unknown>;
        delete brief.facts;
        delete brief.unconfirmedFacts;
        delete brief.withheldFields;
        snapshot.context[ownerContextKey] = context.prompt;
      }
      const next = await reviewCycle(history, snapshot, key, record, infer);
      if (context && (await resolveContext()).digest !== context.digest) throw Error("Owner context changed during review");
      Object.assign(next.cycles.at(-1)!, { inputDigest, ...binding });
      store.commit(version + 1, next);
      return "reviewed";
    } catch (error) {
      if (store.load().version === version + 1) {
        history.reviewAttempt.state = "failed";
        store.commit(version + 1, history);
      }
      throw error;
    }
  }
  return {
    initialize(planRevision: number, items: Parameters<typeof newTeam>[2]) {
      store.commit(0, { team: newTeam(scope, planRevision, items), cycles: [], outcomes: [], acceptedPlans: [] });
    },
    read: () => strategyView(current().history, scope),
    evidence(opportunity: string, revision: number, snapshot: Snapshot) {
      checkSnapshot(snapshot);
      const cycle = current().history.cycles.find(c => c.decision.decisions.some(d =>
        d.id === opportunity && d.previousRevision + 1 === revision));
      if (!cycle?.inputDigest || cycle.inputDigest !== captureDigest(snapshot)) throw Error("Unmatched evidence capture");
      const decision = cycle.decision.decisions.find(d => d.id === opportunity)!;
      const proposal = decision.proposalIndex === null ? null :
        z.object({ opportunities: z.array(z.object({ sources: z.array(z.string()) }).passthrough()) })
          .parse(cycle.output).opportunities[decision.proposalIndex];
      const wanted = new Set(proposal?.sources ?? []);
      const originals = new Map<string, unknown>();
      for (const name of [...collections, ...optionalSources]) {
        for (const row of snapshot[name] ?? []) {
          const ref = `${name}:${(row as { id: string }).id}`;
          if (wanted.has(ref)) originals.set(ref, row);
        }
      }
      // Context includes private business knowledge. Only return cited original rows.
      wanted.delete("context");
      if (originals.size !== wanted.size) throw Error("Incomplete evidence");
      return structuredClone({ cycle: cycle.key, cutoff: cycle.cutoff, decision, proposal,
        originals: Object.fromEntries(originals) });
    },
    request(role: Parameters<typeof requestFact>[2], question: Parameters<typeof requestFact>[3]) {
      const { version, history } = current();
      const before = structuredClone(history.team.questions);
      const status = requestFact(history.team, scope, role, question);
      if (!isDeepStrictEqual(before, history.team.questions)) store.commit(version, history);
      return status;
    },
    run: (key: string, snapshot: Snapshot) => run(key, snapshot),
    runOwnerReview: (key: string, snapshot: Snapshot) => run(key, snapshot, true),
    async reply(key: string, payload: unknown, snapshot: Snapshot) {
      checkSnapshot(snapshot);
      return reconsider(store, scope, key, payload, snapshot, record, infer);
    },
    projectPlan(source: Scope, raw: unknown) {
      const { version, history } = current();
      const status = projectPlan(history, source, raw);
      if (status === "recorded") store.commit(version, history);
      return status;
    },
    measure(evidence: unknown, now: Date) {
      const { version, history } = current();
      if (!history.acceptedPlans?.length) throw Error("Missing accepted plan");
      const before = history.outcomes.length;
      observe(history, evidence, now);
      if (history.outcomes.length === before) return "replay";
      store.commit(version, history);
      return "recorded";
    },
  };
}
