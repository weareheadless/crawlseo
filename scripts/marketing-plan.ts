/** Disposable #43 exchange. Only the synthetic plan and simulated receipts
 * enter this process; the injected session responder never calls a model. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { z } from "zod";
import fixture from "../docs/fixtures/marketing-question-v1.json";
import { observe, projectPlan, reviewCycle, type History } from "../lib/research/marketing-cycle";
import { newTeam } from "../lib/research/marketing-team";
import { commercialObservation } from "../lib/research/commercial-observation";
import { specialistJobs } from "../lib/research/opportunity-session";

const text = z.string().trim().min(1);
const cutoff = "2027-01-29T12:00:00Z";
const followup = "2027-05-01T00:00:00Z";
const expectedCounts = {
  planRevision: 2, decisions: 1, preparationGrants: 2, preparations: 2,
  preparationAttempts: 4, jobsCreated: 2, socialJobs: 0, destinationEffects: 1,
  verifiedDeliveries: 1, followups: 1, heldAssignments: 0,
};
const paths = {
  article: ["authorized", "prepared", "approved", "claimed", "uncertain", "uncertain", "verified", "followup_started"],
  website: ["authorized", "prepared", "approved", "claimed", "failed"],
  social: ["proposed"],
};
const contract = z.object({
  contract: z.literal("marketing-plan/1"), scope: z.object({
    business: text, project: text, site: text, owner: text,
  }).strict(), now: z.string().datetime({ offset: true }),
  plan: z.object({
    revision: z.literal(2), opportunity: z.literal("O1"), recommendationRevision: z.literal(2),
    previousRevision: z.literal(1), proposalIndex: z.literal(0),
    objective: text, metric: z.literal("qualifiedLeads"), unit: z.literal("count"),
  }),
  assignments: z.array(z.object({ id: text, channel: z.enum(["article", "social", "website"]) })).length(3),
  transitions: z.array(z.object({ assignmentId: text, from: text, to: text, reason: text,
    at: z.string().datetime({ offset: true }) })), actual: z.record(text, z.json()),
  evidence: z.json(), missingEvidence: z.json(),
});

async function main() {
  process.env.AI_GATEWAY_URL = "https://gateway.invalid";
  process.env.AI_GATEWAY_TOKEN = "unused";
  const { scope, now, plan, assignments, transitions, actual, evidence, missingEvidence } =
    contract.parse(JSON.parse(readFileSync(0, "utf8")));
  assert.deepEqual(scope, fixture.scope);
  assert.deepEqual(actual, expectedCounts);
  assert.equal(Date.parse(now), Date.parse(followup));
  assert.deepEqual(assignments.map(a => a.channel).sort(), ["article", "social", "website"]);
  assert.equal(new Set(assignments.map(a => a.id)).size, 3);
  const article = assignments.find(a => a.channel === "article")!;
  const clock = new Date(now);
  const measured = commercialObservation(scope, evidence, clock);
  const missing = commercialObservation(scope, missingEvidence, clock);
  for (const key of ["baseline", "approval", "delivery"] as const) assert.deepEqual(missing[key], measured[key]);
  const { target, before, metric, unit } = measured.baseline.data;
  assert.equal(target.action, "publish_article");
  assert.equal(target.assignment, article.id);
  assert.equal(target.opportunity, plan.opportunity);
  assert.equal(target.recommendationRevision, plan.recommendationRevision);
  assert.equal(metric, plan.metric);
  assert.equal(unit, plan.unit);
  assert.equal(Date.parse(before.end) - Date.parse(before.start), 28 * 86400000);
  const after = measured.observation.data.after;
  assert.deepEqual(missing.observation.data, { ...measured.observation.data,
    after: { ...after, value: null, missingReason: missing.observation.data.after.missingReason } });
  assert.equal(transitions.length, Object.values(paths).flat().length);
  for (let i = 1; i < transitions.length; i++)
    assert.ok(Date.parse(transitions[i].at) >= Date.parse(transitions[i - 1].at), "Out-of-order transition");
  for (const { id, channel } of assignments) {
    const steps = transitions.filter(t => t.assignmentId === id);
    assert.deepEqual(steps.map(t => t.to), paths[channel]);
    let previous = "absent";
    let last = Date.parse(cutoff);
    for (const step of steps) {
      assert.equal(step.from, previous);
      const time = Date.parse(step.at);
      assert.ok(time >= last && time <= clock.getTime(), `Invalid chronology: ${channel} ${step.to}`);
      if (channel === "article") {
        if (step.to === "approved") assert.equal(time, Date.parse(measured.approval.data.at));
        if (step.to === "claimed") assert.ok(time <= Date.parse(measured.delivery.data.deliveredAt));
        if (step.to === "uncertain" && previous === "claimed")
          assert.equal(time, Date.parse(measured.delivery.data.deliveredAt));
        if (step.to === "verified") assert.equal(time, Date.parse(measured.delivery.data.verifiedAt));
        if (step.to === "followup_started") assert.ok(time >= Date.parse(after.end));
      }
      previous = step.to;
      last = time;
    }
  }
  assert.equal(after.start, missing.observation.data.after.start);
  assert.equal(after.end, missing.observation.data.after.end);
  assert.equal(missing.observation.data.after.value, null);
  assert.ok(missing.observation.data.after.missingReason);
  assert.equal(missing.difference, null);
  assert.equal(missing.causalAttribution, "unestablished");
  assert.equal(measured.causalAttribution, "unestablished");
  assert.ok(before.value !== null && after.value !== null);
  assert.equal(measured.difference, after.value - before.value);

  async function cycle(history: History, cutoff: string, previousRevision: number) {
    const snapshot = {
      context: { brief: { projectId: scope.project, siteId: scope.site }, cutoff,
        pages: 1, search: 0, totals: 0, ga4: 0, competition: 0, research: 0, work: 0 },
      pages: [{ id: "synthetic", objective: plan.objective }], search: [], totals: [], ga4: [],
      competition: [], research: [], work: [],
    };
    let calls = 0;
    const result = await reviewCycle(history, snapshot, `cycle:${previousRevision}`, () => {}, async ({ messages }) => {
      const input = JSON.parse(String(messages![1].content));
      assert.deepEqual(input.context.outcomes, history.outcomes);
      assert.equal(input.context.team.planRevision, previousRevision);
      calls++;
      if (!input.specialistInterpretations) return { notes: "Simulated investigation", findings: [] };
      assert.deepEqual(Object.keys(input.specialistInterpretations), Object.keys(specialistJobs));
      if (previousRevision === 2) {
        assert.deepEqual(input.context.previousStrategy, history.cycles[0].decision);
        assert.deepEqual(input.context.acceptedPlans, [plan]);
      }
      return { notes: "Simulated director", opportunities: [{ title: plan.objective, case: "Synthetic exercise",
        change: "Article", measure: metric, uncertainty: "No attribution", sources: ["pages:synthetic"] }],
        strategy: { objective: plan.objective, audience: "Prospects", offer: "Bookings",
          channels: assignments.map(a => a.channel), rationale: "Synthetic", measure: metric,
          window: "28 days", continuity: "Simulation", decisions: [{ id: plan.opportunity,
            previousRevision, disposition: "change", reason: "Simulation", dependsOn: [], proposalIndex: 0 }] } };
    });
    assert.equal(calls, Object.keys(specialistJobs).length + 1);
    return result;
  }
  const team = newTeam(scope, fixture.initial.planRevision, [
    { ...fixture.initial.opportunity, reasoning: "Synthetic prior recommendation" },
  ]);
  const first = await cycle({ team, cycles: [], outcomes: [] }, cutoff, plan.previousRevision);
  assert.equal(first.team.recommendations[0].revision, plan.recommendationRevision);
  assert.throws(() => projectPlan(first, fixture.control, plan), /scope/);
  assert.throws(() => projectPlan(first, scope, { ...plan, recommendationRevision: 1 }), /Stale/);
  assert.equal(projectPlan(first, scope, plan), "recorded");
  assert.equal(projectPlan(first, scope, plan), "replay");
  assert.throws(() => projectPlan(first, scope, { ...plan, metric: "sales" }), /Conflicting/);
  for (const [raw, expected, alternative] of [[evidence, measured, missingEvidence],
    [missingEvidence, missing, evidence]] as const) {
    const history = structuredClone(first);
    observe(history, raw, clock);
    observe(history, raw, clock);
    assert.throws(() => observe(history, alternative, clock), /Observation conflict/);
    assert.throws(() => observe(history, raw, new Date(Date.parse(after.end) - 1)), /immature/);
    const foreign = structuredClone(expected);
    foreign.delivery.scope.site = fixture.siblingSite;
    const records = { baseline: foreign.baseline, approval: foreign.approval, delivery: foreign.delivery,
      observation: foreign.observation };
    assert.throws(() => observe(history, records, clock), /scope/);
    foreign.delivery.scope.site = scope.site;
    for (const assignment of assignments.filter(a => a.id !== article.id)) {
      const other = structuredClone(records);
      other.delivery.data.target.assignment = assignment.id;
      assert.throws(() => observe(history, other, clock), /mismatch/);
    }
    const expired = structuredClone(records);
    expired.approval.data.expires = expired.delivery.data.deliveredAt;
    assert.throws(() => observe(history, expired, clock), /immature/);
    const changed = structuredClone(records);
    changed.delivery.data.target.destinationRevision += "-changed";
    assert.throws(() => observe(history, changed, clock), /mismatch/);
    for (const record of [records.baseline, records.delivery, records.approval])
      record.data.target.recommendationRevision = 1;
    assert.throws(() => observe(history, records, clock), /strategy revision/);
    assert.deepEqual(history.outcomes, [expected]);
    const next = await cycle(history, followup, plan.revision);
    assert.deepEqual(next.outcomes, [expected]);
    assert.equal(next.team.planRevision, plan.revision);
  }
  console.log(JSON.stringify({ actual, transitions: transitions.length, difference: measured.difference,
    missingDifference: missing.difference, attribution: measured.causalAttribution, simulatedCycles: 3 }));
}
void main();
