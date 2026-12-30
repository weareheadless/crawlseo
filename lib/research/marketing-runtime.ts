import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { historyStore, observe, projectPlan, reconsider, reviewCycle, type History } from "./marketing-cycle";
import { needsReview, newTeam, requestFact, type Scope } from "./marketing-team";
import type { Snapshot } from "./opportunity-session";

/** Read the current revision of each item, including across partial reviews.
 * Only WAH can authorize work. Never recover a priority from a superseded proposal. */
export function strategyView(history: History, mapping: Scope) {
  const { team, cycles, reviewAttempt } = history;
  if (!isDeepStrictEqual(mapping, team.scope)) throw Error("Wrong strategy scope");
  const latest = cycles.at(-1);
  const full = cycles.findLast(c => !c.affectedOnly);
  const direction = full?.decision;
  const items = team.recommendations.map(item => {
    const cycle = cycles.findLast(c => c.decision.decisions.some(d =>
      d.id === item.id && d.previousRevision + 1 === item.revision));
    const d = cycle?.decision.decisions.find(d => d.id === item.id);
    const pending = team.reviews.some(r => r.opportunity === item.id && r.state === "pending");
    const status = pending ? "pending" : reviewAttempt ? "stale" : !d ? "unreviewed" :
      d.disposition === "hold" ? "hold" : needsReview(team, item) ? "conditional" : "proposed";
    const proposal = cycle && d && d.proposalIndex !== null && ["conditional", "proposed"].includes(status)
      ? z.object({ opportunities: z.array(z.unknown()) }).parse(cycle.output).opportunities[d.proposalIndex] : null;
    return { ...item, status, cutoff: cycle?.cutoff, cycle: cycle?.key, proposal };
  });
  const questions = team.questions.filter(q => q.status === "open").map(q => ({
    ...q, requests: q.requests.filter(r => items.some(i =>
      i.id === r.opportunity && i.revision === r.opportunityRevision && i.dependsOn.includes(r.fact))),
  })).filter(q => q.requests.length);
  return structuredClone({
    scope: mapping, planRevision: team.planRevision, cutoff: latest?.cutoff,
    status: reviewAttempt?.state ?? (items.some(i => i.status === "pending") ? "pending" : latest ? "reviewed" : "unreviewed"),
    strategy: direction && { objective: direction.objective, audience: direction.audience,
      offer: direction.offer, channels: direction.channels, rationale: direction.rationale,
      measure: direction.measure, window: direction.window, continuity: direction.continuity, cutoff: full?.cutoff },
    items, questions,
    acceptedPlans: history.acceptedPlans ?? [], outcomes: history.outcomes, thisMonth: [],
  });
}

/** Trusted local adapter. Scope is supplied independently of the snapshot and
 * every incoming event. All writers use the same versioned history. */
export function marketingRuntime(root: string, mapping: Scope, record: (event: object) => void,
  infer?: Parameters<typeof reviewCycle>[4]) {
  const scope = structuredClone(mapping);
  const store = historyStore(root, scope);
  function current() {
    const { version, history } = store.load();
    if (!history) throw Error("Missing team");
    return { version, history };
  }
  function checkSnapshot(snapshot: Snapshot) {
    const brief = z.object({ projectId: z.literal(scope.project), siteId: z.literal(scope.site) });
    return z.object({ brief, cutoff: z.string().datetime() }).parse(snapshot.context).cutoff;
  }
  return {
    initialize(planRevision: number, items: Parameters<typeof newTeam>[2]) {
      store.commit(0, { team: newTeam(scope, planRevision, items), cycles: [], outcomes: [], acceptedPlans: [] });
    },
    read: () => strategyView(current().history, scope),
    request(role: Parameters<typeof requestFact>[2], question: Parameters<typeof requestFact>[3]) {
      const { version, history } = current();
      const before = structuredClone(history.team.questions);
      const status = requestFact(history.team, scope, role, question);
      if (!isDeepStrictEqual(before, history.team.questions)) store.commit(version, history);
      return status;
    },
    async run(key: string, snapshot: Snapshot) {
      const cutoff = checkSnapshot(snapshot);
      const { version, history } = current();
      const inputDigest = createHash("sha256").update(JSON.stringify(snapshot)).digest("hex");
      const prior = history.cycles.find(c => c.key === key);
      if (!key.trim() || key.startsWith("facts:") || (prior && prior.inputDigest !== inputDigest))
        throw Error("Invalid or conflicting cycle key");
      if (prior) return "replay";
      const attempt = history.reviewAttempt;
      if ((attempt?.key === key && attempt.inputDigest !== inputDigest) ||
          Date.parse(cutoff) < Date.parse(attempt?.cutoff ?? cutoff) ||
          Date.parse(cutoff) < Date.parse(history.cycles.at(-1)?.cutoff ?? cutoff))
        throw Error("Conflicting or stale snapshot");
      history.reviewAttempt = { key, cutoff, inputDigest, state: "running" };
      store.commit(version, history);
      try {
        const next = await reviewCycle(history, snapshot, key, record, infer);
        next.cycles.at(-1)!.inputDigest = inputDigest;
        store.commit(version + 1, next);
        return "reviewed";
      } catch (error) {
        if (store.load().version === version + 1) {
          history.reviewAttempt.state = "failed";
          store.commit(version + 1, history);
        }
        throw error;
      }
    },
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
