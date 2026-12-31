import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { investigation, specialistJobs } from "./opportunity-session";

const id = z.string().min(1).refine(s => s.trim() === s);
const revision = z.number().int().nonnegative();
// An assessment can precede designation of a human. No actor can match null.
const scopeSchema = z.object({ business: id, project: id, site: id, owner: id.nullable() }).strict();
export type Scope = z.infer<typeof scopeSchema>;
const requestSchema = investigation.shape.questions.unwrap().element;
type Request = z.infer<typeof requestSchema>;
type Role = keyof typeof specialistJobs | "social_media_manager" | "copywriter" | "director";
const eventSchema = z.object({
  kind: z.enum(["answer", "unsolicited", "unknown", "dismissed", "withdrawn"]),
  actor: id, at: z.string().datetime({ offset: true }), fact: id, baseRevision: revision,
  question: id.optional(), questionRevision: revision.positive().optional(),
  value: z.json().optional(),
}).strict();
type Event = z.infer<typeof eventSchema>;
export type Recommendation = {
  id: string; revision: number; dependsOn: string[]; reasoning: string;
};
type Question = Pick<Request, "question" | "revision" | "fact" | "baseRevision"> & {
  requests: (Request & { role: Role })[];
  status: "open" | "answered" | "unknown" | "dismissed" | "superseded";
};
type Review = {
  opportunity: string; revision: number; fact: string; factRevision: number;
  event: string; state: "pending" | "superseded" | "reviewed";
};

/** Intelligence projection only. The authenticated mapping comes from the caller,
 * never from a reply. There is deliberately no permission or dispatch operation. */
export function newTeam(mapping: Scope, planRevision: number, items: Recommendation[]) {
  const recommendations = z.array(z.object({
    id, revision: revision.positive(), dependsOn: z.array(id), reasoning: id,
  }).strict()).parse(items);
  if (new Set(items.map(item => item.id)).size !== items.length) throw Error("Ambiguous recommendation");
  return {
    scope: scopeSchema.parse(mapping), planRevision: revision.parse(planRevision),
    recommendations, questions: [] as Question[], reviews: [] as Review[],
    events: [] as { key: string; payload: Event; result: "accepted" | "retained_stale"; revision: number }[],
  };
}
export type Team = ReturnType<typeof newTeam>;

function scoped(team: Team, mapping: Scope) {
  if (!isDeepStrictEqual(team.scope, scopeSchema.parse(mapping))) throw Error("Wrong owner or scope");
}
export function currentFact(team: Team, fact: string) {
  return team.events.findLast(e => e.result === "accepted" && e.payload.fact === fact &&
    e.payload.kind !== "unknown" && e.payload.kind !== "dismissed");
}

export function requestFact(team: Team, mapping: Scope, role: Role, raw: Request) {
  scoped(team, mapping);
  if (role !== "director" && role !== "social_media_manager" && role !== "copywriter" && !Object.hasOwn(specialistJobs, role)) throw Error("Unknown role");
  if (role === "copywriting") role = "copywriter";
  if (role === "social") role = "social_media_manager";
  const req = requestSchema.parse(raw);
  const item = team.recommendations.find(r => r.id === req.opportunity);
  if (!item || item.revision !== req.opportunityRevision || !item.dependsOn.includes(req.fact))
    throw Error("Unknown recommendation dependency");
  const current = currentFact(team, req.fact);
  if (current && current.payload.kind !== "withdrawn") return "known";
  if ((current?.revision ?? 0) !== req.baseRevision) throw Error("Stale fact");
  const previous = team.questions.findLast(q => q.question === req.question);
  if (previous && previous.revision > req.revision) throw Error("Stale question");
  let shared = previous;
  if (!shared || shared.revision !== req.revision) {
    if (previous?.status === "open") previous.status = "superseded";
    shared = { question: req.question, revision: req.revision, fact: req.fact,
      baseRevision: req.baseRevision, requests: [], status: "open" };
    team.questions.push(shared);
  }
  if (shared.fact !== req.fact || shared.baseRevision !== req.baseRevision) throw Error("Question conflict");
  const request = { ...req, role };
  if (!shared.requests.some(other => isDeepStrictEqual(other, request))) shared.requests.push(request);
  return shared.status;
}

export function receiveFact(team: Team, mapping: Scope, key: string, input: unknown) {
  scoped(team, mapping);
  id.parse(key);
  const payload = eventSchema.parse(input);
  if (!team.scope.owner || payload.actor !== team.scope.owner) throw Error("Wrong actor");
  const prior = team.events.find(e => e.key === key);
  if (prior) return isDeepStrictEqual(prior.payload, payload) ? "replay" : "conflict";
  const { fact, baseRevision, kind } = payload;
  const reply = kind !== "unsolicited" && kind !== "withdrawn";
  const providesValue = kind === "answer" || kind === "unsolicited";
  if (providesValue !== (payload.value !== undefined && payload.value !== null) ||
      (!providesValue && payload.value !== undefined)) throw Error("Invalid fact value");
  const question = team.questions.find(q => q.question === payload.question && q.revision === payload.questionRevision);
  if (reply ? (!question || question.fact !== fact || question.baseRevision !== baseRevision)
    : (payload.question !== undefined || payload.questionRevision !== undefined)) throw Error("Invalid question reference");
  const current = currentFact(team, fact);
  const version = current?.revision ?? 0;
  if (baseRevision > version) throw Error("Missing preceding revision");
  const active = team.recommendations.filter(r => r.dependsOn.includes(fact));
  if (version !== baseRevision || (current && Date.parse(payload.at) < Date.parse(current.payload.at)) ||
      (question && (question.status !== "open" || !question.requests.some(req =>
        active.some(r => r.id === req.opportunity && r.revision === req.opportunityRevision))))) {
    team.events.push({ key, payload, result: "retained_stale", revision: version });
    return "retained_stale";
  }
  if (kind === "unknown" || kind === "dismissed") {
    question!.status = kind;
    // A response without a declaration does not advance the fact.
    team.events.push({ key, payload, result: "accepted", revision: version });
    return "accepted";
  }
  team.events.push({ key, payload, result: "accepted", revision: version + 1 });
  for (const q of team.questions) {
    if (q.status === "open" && q.fact === fact) q.status = q === question ? "answered" : "superseded";
  }
  for (const item of active) {
    team.reviews.push({ opportunity: item.id, revision: item.revision, fact,
      factRevision: version + 1, event: key, state: "pending" });
  }
  return "accepted";
}

export function needsReview(team: Team, item: Pick<Recommendation, "id" | "revision">) {
  const current = team.recommendations.find(r => r.id === item.id);
  return !current || current.revision !== item.revision ||
    team.reviews.some(r => r.opportunity === item.id && r.state === "pending") ||
    current.dependsOn.some(fact => {
      const source = currentFact(team, fact);
      return !source || source.payload.kind === "withdrawn";
    });
}
