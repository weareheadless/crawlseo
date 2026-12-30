import { createHash, randomUUID } from "node:crypto";
import { linkSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { checkInvestigation, opportunitySession, specialistJobs, type Snapshot } from "./opportunity-session";
import { strategy } from "./opportunity-review";
import { receiveFact, requestFact, type Scope, type Team } from "./marketing-team";
import { commercialObservation } from "./commercial-observation";

type Report = ReturnType<typeof checkInvestigation>;
type Reports = Record<keyof typeof specialistJobs, Report>;
type Cycle = {
  key: string; cutoff: string; planRevision: number; reports: Reports;
  affectedOnly: boolean;
  output: unknown; decision: z.infer<typeof strategy>; reviewedEvents: string[];
};
export type History = { team: Team; cycles: Cycle[]; outcomes: ReturnType<typeof commercialObservation>[] };

export function observe(history: History, evidence: unknown, now: Date) {
  const result = commercialObservation(history.team.scope, evidence, now);
  const { target, metric } = result.baseline.data;
  if (!history.cycles.some(c => Date.parse(c.cutoff) <= Date.parse(result.approval.data.at) &&
      c.decision.decisions.some(d => d.id === target.opportunity &&
      d.previousRevision + 1 === target.recommendationRevision && d.proposalIndex !== null)))
    throw Error("Unknown strategy revision");
  const existing = history.outcomes.find(o => o.delivery.data.target.assignment === target.assignment &&
    o.baseline.data.metric === metric &&
    Date.parse(o.observation.data.after.start) === Date.parse(result.observation.data.after.start));
  if (existing && !isDeepStrictEqual(existing, result)) throw Error("Observation conflict");
  if (!existing) history.outcomes.push(result);
}
type Infer = Parameters<typeof opportunitySession>[3];

/** Private replay store. Immutable versions; racing reviewers cannot both
 * replace the same head. Directories are supplied by the trusted local runner. */
export function historyStore(root: string, mapping: Scope) {
  const prefix = createHash("sha256").update(JSON.stringify(
    [mapping.business, mapping.project, mapping.site])).digest("hex");
  const path = (n: number) => join(root, `${prefix}.${n}.json`);
  function load() {
    let version = 0;
    let history: History | undefined;
    for (;;) {
      try {
        history = JSON.parse(readFileSync(path(version + 1), "utf8")) as History;
        if (!isDeepStrictEqual(history.team.scope, mapping)) throw Error("Wrong mapping");
        version++;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        return { version, history };
      }
    }
  }
  function commit(version: number, history: History) {
    if (!isDeepStrictEqual(history.team.scope, mapping) || load().version !== version) throw Error("Stale review or mapping");
    const temp = join(root, randomUUID());
    writeFileSync(temp, JSON.stringify(history), { flag: "wx", mode: 0o600 });
    try { linkSync(temp, path(version + 1)); } finally { unlinkSync(temp); }
  }
  return { load, commit };
}

function successors(direction: z.infer<typeof strategy>) {
  return direction.decisions.filter(d => d.disposition !== "stop").map(d => ({
    id: d.id, revision: d.previousRevision + 1, dependsOn: d.dependsOn, reasoning: d.reason,
  }));
}

export function validateDirection(team: Team, raw: unknown) {
  const response = z.object({ strategy, opportunities: z.array(z.unknown()) }).parse(raw);
  const remaining = new Map(team.recommendations.map(r => [r.id, r.revision]));
  const ids = new Set<string>();
  const indexes = new Set<number>();
  for (const d of response.strategy.decisions) {
    if (ids.has(d.id) || (remaining.get(d.id) ?? 0) !== d.previousRevision) throw Error("Duplicate or stale recommendation");
    ids.add(d.id);
    remaining.delete(d.id);
    if ((d.disposition === "hold" || d.disposition === "stop") !== (d.proposalIndex === null))
      throw Error("Invalid disposition");
    if (d.proposalIndex !== null) {
      if (indexes.has(d.proposalIndex) || d.proposalIndex >= response.opportunities.length) throw Error("Invalid proposal index");
      indexes.add(d.proposalIndex);
    }
  }
  if (remaining.size || indexes.size !== response.opportunities.length) throw Error("Unresolved strategy references");
  if (response.strategy.questions?.length) {
    const candidate = { ...structuredClone(team), recommendations: successors(response.strategy) };
    for (const request of response.strategy.questions)
      requestFact(candidate, candidate.scope, "director", request);
  }
  return response.strategy;
}

export async function reviewCycle(history: History, snapshot: Snapshot, key: string,
  record: (event: object) => void, infer?: Infer, affectedOnly = false) {
  const { team, cycles } = structuredClone(history);
  const { projectId, siteId } = z.object({ projectId: z.string(), siteId: z.string() }).parse(snapshot.context.brief);
  const cutoff = z.string().datetime().parse(snapshot.context.cutoff);
  if (team.events.some(e => Date.parse(e.payload.at) > Date.parse(cutoff)))
    throw Error("Owner event after cycle cutoff");
  if (history.outcomes.some(o => Date.parse(o.observation.data.after.end) > Date.parse(cutoff)))
    throw Error("Outcome after cycle cutoff");
  if (projectId !== team.scope.project || siteId !== team.scope.site ||
      cycles.some(c => c.key === key || Date.parse(c.cutoff) > Date.parse(cutoff))) throw Error("Invalid cycle or scope");
  const reports = {} as Reports;
  const previous = cycles.at(-1);
  const pending = team.reviews.filter(r => r.state === "pending");
  const affected = new Set(pending.map(r => r.opportunity));
  const unrelated = affectedOnly ? team.recommendations.filter(r => !affected.has(r.id)) : [];
  if (affectedOnly) team.recommendations = team.recommendations.filter(r => affected.has(r.id));
  // Consecutive partial reviews may cover different work. The last response
  // alone no longer contains the current proposal for every active item.
  const earlierDecisions = previous?.affectedOnly ? team.recommendations.flatMap(item => {
    const cycle = cycles.findLast(c => c.decision.decisions.some(d =>
      d.id === item.id && d.previousRevision + 1 === item.revision));
    if (!cycle || cycle === previous) return [];
    const decision = cycle.decision.decisions.find(d => d.id === item.id)!;
    const { opportunities } = z.object({ opportunities: z.array(z.unknown()) }).parse(cycle.output);
    return [{ key: cycle.key, cutoff: cycle.cutoff, decision,
      proposal: decision.proposalIndex === null ? null : opportunities[decision.proposalIndex] }];
  }) : [];
  const input = () => ({ ...snapshot, context: { ...snapshot.context, team, unrelated,
    ...(earlierDecisions.length && { earlierDecisions }),
    reviewScope: affectedOnly ? "Reconsider only the listed affected recommendations. Leave unrelated work unchanged." : "Full cycle",
    previousStrategy: previous?.decision, previousProposal: previous?.output,
    previousFullStrategy: cycles.findLast(c => !c.affectedOnly)?.decision,
    outcomes: history.outcomes } });
  for (const role of Object.keys(specialistJobs) as (keyof Reports)[]) {
    const report = await opportunitySession(input(), undefined, event => record({ role, event }), infer,
      { investigate: role, checkRequests: candidate => {
        const copy = structuredClone(team);
        for (const request of candidate.questions ?? []) requestFact(copy, copy.scope, role, request);
      } }) as Report;
    reports[role] = report;
    for (const request of report.questions ?? []) requestFact(team, team.scope, role, request);
  }
  const output = await opportunitySession(input(), undefined, event => record({ role: "director", event }), infer,
    { specialists: reports, director: raw => {
      const result = validateDirection(team, raw);
      for (const d of result.decisions) {
        if (affectedOnly && !affected.has(d.id)) throw Error("Outside review scope");
        if (d.previousRevision === 0 && cycles.some(c => c.decision.decisions.some(old => old.id === d.id)))
          throw Error("Retired recommendation ID");
      }
    } });
  const decision = validateDirection(team, output);
  for (const review of pending) review.state = "reviewed";
  team.recommendations = successors(decision);
  for (const request of decision.questions ?? []) requestFact(team, team.scope, "director", request);
  team.recommendations.push(...unrelated);
  // Retain the original request and explicitly carry its dependency to the
  // successor when the director kept the same unresolved fact.
  for (const q of team.questions.filter(q => q.status === "open")) {
    for (const req of [...q.requests]) {
      const next = team.recommendations.find(r => r.id === req.opportunity && r.revision === req.opportunityRevision + 1);
      const disposition = decision.decisions.find(d => d.id === req.opportunity)?.disposition;
      if (next?.dependsOn.includes(req.fact) && (disposition === "continue" || disposition === "hold")) {
        const { role, ...reference } = req;
        requestFact(team, team.scope, role, { ...reference, opportunityRevision: next.revision });
      }
    }
    if (!q.requests.some(req => team.recommendations.some(r => r.id === req.opportunity && r.revision === req.opportunityRevision)))
      q.status = "superseded";
  }
  cycles.push({ key, cutoff, affectedOnly, planRevision: team.planRevision, reports, output, decision,
    reviewedEvents: [...new Set(pending.map(r => r.event))] });
  return { team, cycles, outcomes: history.outcomes };
}

/** Persist evidence before inference. Retry after failure resumes outstanding
 * work; an intervening owner update invalidates the in-flight result. */
export async function reconsider(store: ReturnType<typeof historyStore>, mapping: Scope,
  eventId: string, payload: unknown, snapshot: Snapshot, record: (event: object) => void, infer?: Infer) {
  const { version, history } = store.load();
  if (!history) throw Error("Missing team");
  const result = receiveFact(history.team, mapping, eventId, payload);
  if (result === "conflict") return result;
  if (result !== "replay") store.commit(version, history);
  const latest = store.load();
  if (!latest.history?.team.reviews.some(r => r.state === "pending")) return result;
  const reviewed = await reviewCycle(latest.history, snapshot, `facts:${latest.version}`, record, infer, true);
  store.commit(latest.version, reviewed);
  return result;
}
