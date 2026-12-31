import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import f from "../docs/fixtures/marketing-question-v1.json";
import { currentFact, needsReview, newTeam, receiveFact, requestFact } from "@/lib/research/marketing-team";
import { historyStore, observe, reconsider, reviewCycle, validateDirection } from "@/lib/research/marketing-cycle";
import { specialistJobs } from "@/lib/research/opportunity-session";
import { commercialObservation } from "@/lib/research/commercial-observation";
import { marketingRuntime, strategyView } from "@/lib/research/marketing-runtime";

const { scope, initial, events } = f;
const { id: question, ...detail } = initial.question;
const q = { ...detail, question, opportunityRevision: 1 };
function setup() {
  const team = newTeam(scope, initial.planRevision, [initial.opportunity, initial.unrelated]
    .map(item => ({ ...item, reasoning: "Original reasoning" })));
  for (const role of ["copywriter", "social_media_manager"] as const) requestFact(team, scope, role, q);
  return team;
}
function event(key: string, replace?: string) {
  const { capacity, ...rest } = events[key as keyof typeof events];
  return { ...rest, value: replace ?? capacity };
}
it("projects the six pinned checkpoints once per dependency and preserves sources", () => {
  const team = setup();
  expect(team.questions).toHaveLength(1);
  expect(team.questions[0].requests).toHaveLength(2);
  for (const step of f.steps) {
    const result = receiveFact(team, scope, step.event, event(step.event, step.replaceCapacity));
    expect({ result, factRevision: currentFact(team, "F1")?.revision,
      O1: team.reviews.filter(r => r.opportunity === "O1").length }).toEqual(step.expect);
  }
  expect(team.events.map(e => e.key)).toEqual(["E1", "E2", "E3"]);
  expect(team.events[2].result).toBe("retained_stale");
  expect(currentFact(team, "F1")?.payload.value).toBe("full");
  expect(team.planRevision).toBe(1);
  expect(team.reviews).toHaveLength(2);
  expect(requestFact(team, scope, "search", q)).toBe("known");
  expect(needsReview(team, initial.unrelated)).toBe(false);
});
it.each(["unknown", "dismissed"])("keeps %s distinct from silence and a fact", kind => {
  const team = setup();
  requestFact(team, scope, "brand", { ...q, question: "Q2" });
  expect(needsReview(team, initial.opportunity)).toBe(true);
  expect(needsReview(team, initial.unrelated)).toBe(false);
  receiveFact(team, scope, "unknown", { ...event("E1"), kind, value: undefined });
  expect(team.questions.map(x => x.status)).toEqual([kind, "open"]);
  expect(currentFact(team, "F1")).toBeUndefined();
  expect(team.reviews).toEqual([]);
});
it("rejects wrong identity, sibling, future base, conflicting questions and superseded replies", () => {
  const team = setup();
  for (const mapping of [f.control, { ...scope, site: f.siblingSite }, { ...scope, owner: "A2" }])
    expect(() => receiveFact(team, mapping, "E1", event("E1"))).toThrow();
  expect(() => receiveFact(team, scope, "E1", { ...event("E1"), actor: "A2" })).toThrow();
  expect(() => receiveFact(team, scope, "E2", event("E2"))).toThrow();
  expect(() => requestFact(team, scope, "brand", { ...q, fact: "other" })).toThrow();
  team.recommendations[0].revision++;
  expect(receiveFact(team, scope, "E1", event("E1"))).toBe("retained_stale");
  expect(needsReview(team, initial.opportunity)).toBe(true);
  expect(team.reviews).toEqual([]);
});

const snapshot = { context: { brief: { projectId: scope.project, siteId: scope.site },
  cutoff: "2026-12-05T00:00:00Z", pages: 0, search: 0, totals: 0, ga4: 0, competition: 0, research: 0, work: 0 },
  pages: [], search: [], totals: [], ga4: [], competition: [], research: [], work: [] };
const hold = (previousRevision: number) => ({ opportunities: [], notes: "Uncertain", strategy: {
  objective: "Demand", audience: "Customers", offer: "Bookings", channels: [], rationale: "Limits",
  measure: "Qualified bookings", window: "One month", continuity: "Hold pending review",
  decisions: ["O1"].map(id => ({ id, previousRevision, disposition: "hold",
    reason: "Wait", dependsOn: id === "O1" ? ["F1"] : [], proposalIndex: null })),
} });
let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "marketing-"));
  vi.stubEnv("AI_GATEWAY_URL", "https://gateway.invalid");
  vi.stubEnv("AI_GATEWAY_TOKEN", "test");
});
afterEach(() => { rmSync(root, { recursive: true, force: true }); vi.unstubAllEnvs(); });
it("persists before inference, resumes after failure and includes the previous strategy", async () => {
  const store = historyStore(root, scope);
  store.commit(0, { team: setup(), cycles: [], outcomes: [] });
  const failed = vi.fn().mockRejectedValue(Error("offline"));
  await expect(reconsider(store, scope, "E1", event("E1"), snapshot, vi.fn(), failed)).rejects.toThrow("offline");
  expect(store.load().history?.team.reviews[0].state).toBe("pending");
  let previous = 1;
  const infer = vi.fn(async ({ messages }) => {
    const input = JSON.parse(messages[1].content);
    if (!input.specialistInterpretations) return { notes: "Independent", findings: [] };
    expect(Object.keys(input.specialistInterpretations)).toEqual(Object.keys(specialistJobs));
    if (previous === 2) expect(input.context.previousStrategy).toEqual(hold(1).strategy);
    return hold(previous++);
  });
  for (const key of ["E1", "E1", "E2", "E3"]) await reconsider(store, scope, key, event(key), snapshot, vi.fn(), infer);
  expect(infer).toHaveBeenCalledTimes(18);
  const { version, history } = store.load();
  expect(history!.cycles.map(c => c.reviewedEvents)).toEqual([["E1"], ["E2"]]);
  expect(history!.team.recommendations[0].revision).toBe(3);
  expect(history!.team.recommendations[1]).toEqual(setup().recommendations[1]);
  expect(history!.team.planRevision).toBe(1);
  expect(() => validateDirection(history!.team, hold(1))).toThrow("stale");
  store.commit(version, history!);
  expect(() => store.commit(version, history!)).toThrow("Stale");
  expect(historyStore(root, f.control).load().history).toBeUndefined();
  await expect(reviewCycle(history!, { ...snapshot, context: { ...snapshot.context, brief: {} } },
    "next", vi.fn(), infer)).rejects.toThrow();
});

it("retains a pending reply until the review cutoff includes it", async () => {
  const store = historyStore(root, scope);
  store.commit(0, { team: setup(), cycles: [], outcomes: [] });
  const early = { ...snapshot, context: { ...snapshot.context, cutoff: "2026-12-01T09:59:59Z" } };
  const infer = vi.fn(async ({ messages }) => JSON.parse(messages[1].content).specialistInterpretations
    ? hold(1) : { notes: "Independent", findings: [] });
  await expect(reconsider(store, scope, "E1", event("E1"), early, vi.fn(), infer)).rejects.toThrow("cutoff");
  expect(infer).not.toHaveBeenCalled();
  expect(store.load().history!.team.reviews[0].state).toBe("pending");
  expect(await reconsider(store, scope, "E1", event("E1"), snapshot, vi.fn(), infer)).toBe("replay");
  expect(store.load().history!.team.reviews[0].state).toBe("reviewed");
});

it("restores the matching proposal when the last review covered different work", async () => {
  const team = setup();
  team.recommendations[1].dependsOn = ["F2"];
  const proposal = { title: "Second proposal", case: "Evidence", change: "Test",
    observation: "Weekend enquiries", ownerRole: "Confirm availability",
    measure: "Bookings", uncertainty: "Capacity", sources: ["pages:p"] };
  const evidence = { ...snapshot, pages: [{ id: "p" }], context: { ...snapshot.context, pages: 1 } };
  const full = hold(1);
  const second = { id: "O2", previousRevision: 1, disposition: "continue", reason: "Keep",
    dependsOn: ["F2"], proposalIndex: 0 };
  const first = await reviewCycle({ team, cycles: [], outcomes: [] }, evidence, "monthly", vi.fn(), async ({ messages }) =>
    JSON.parse(String(messages![1].content)).specialistInterpretations
      ? { ...full, opportunities: [proposal], strategy: { ...full.strategy, decisions: [...full.strategy.decisions, second] } }
      : { notes: "Independent", findings: [] });
  first.cycles[0].reports.search.findings.push({ observation: "A", implication: "B", uncertainty: "C", sources: ["pages:p"] });
  expect(strategyView(first, scope).items.find(i => i.id === "O2")?.contributors).toEqual(["search"]);
  receiveFact(first.team, scope, "E1", event("E1"));
  const partial = await reviewCycle(first, evidence, "first reply", vi.fn(), async ({ messages }) =>
    JSON.parse(String(messages![1].content)).specialistInterpretations ? hold(2) : { notes: "Independent", findings: [] }, true);
  receiveFact(partial.team, scope, "other", { ...event("E2"), fact: "F2", baseRevision: 0 });
  const result = await reviewCycle(partial, evidence, "second reply", vi.fn(), async ({ messages }) => {
    const input = JSON.parse(String(messages![1].content));
    expect(input.context.earlierDecisions).toMatchObject([{ key: "monthly", decision: second, proposal }]);
    const response = hold(2);
    response.strategy.objective = "Repeat bookings";
    Object.assign(response.strategy.decisions[0], { id: "O2", dependsOn: ["F2"] });
    return input.specialistInterpretations ? response : { notes: "Independent", findings: [] };
  }, true);
  expect(result.cycles.at(-1)?.reviewedEvents).toEqual(["other"]);
  const view = strategyView(result, scope);
  expect(view.strategy?.objective).toBe("Demand");
  expect(view.investigations?.find(i => i.role === "search")).toEqual({ role: "search", notes: first.cycles[0].reports.search.notes, findings: first.cycles[0].reports.search.findings });
  expect(view.investigationCycle).toBe("monthly");
  expect(view.items.find(i => i.id === "O2")?.contributors).toEqual([]);
  expect(view.items.find(i => i.id === "O2")?.objective).toBe("Repeat bookings");
  expect(view.items.find(i => i.id === "O1")?.objective).toBe("Demand");
});

it("admits a single effective result from simultaneous reviewers of the same reply", async () => {
  const store = historyStore(root, scope);
  store.commit(0, { team: setup(), cycles: [], outcomes: [] });
  const infer = vi.fn(async ({ messages }) => JSON.parse(messages[1].content).specialistInterpretations
    ? hold(1) : { notes: "Independent", findings: [] });
  const run = () => reconsider(store, scope, "E1", event("E1"), snapshot, vi.fn(), infer);
  const settled = await Promise.allSettled([run(), run()]);
  expect(settled.filter(r => r.status === "fulfilled")).toHaveLength(1);
  expect(store.load().history?.cycles).toHaveLength(1);
  expect(store.load().history?.team.events).toHaveLength(1);
  expect(await run()).toBe("replay");
});

it("lets the director raise a missing fact for a new proposal and correct its revision once", async () => {
  const team = newTeam(scope, 1, []);
  const response = hold(0);
  let attempts = 0;
  const next = await reviewCycle({ team, cycles: [], outcomes: [] }, snapshot, "new", vi.fn(), async ({ messages }) => {
    if (!JSON.parse(String(messages![1].content)).specialistInterpretations) return { notes: "Independent", findings: [] };
    const request = { ...q, opportunityRevision: ++attempts === 1 ? 2 : 1 };
    return { ...response, strategy: { ...response.strategy, questions: [request] } };
  });
  expect(attempts).toBe(2);
  expect(team.questions).toEqual([]);
  expect(next.team.questions).toMatchObject([{ status: "open", requests: [{ ...q, role: "director" }] }]);
  expect(requestFact(next.team, scope, "social", q)).toBe("open");
  expect(next.team.questions).toHaveLength(1);
  expect(receiveFact(next.team, scope, "E1", event("E1"))).toBe("accepted");
  expect(next.team.reviews).toMatchObject([{ opportunity: "O1", revision: 1 }]);
  expect(next.team.planRevision).toBe(1);
});

it.each([true, false])("links a changed proposal only to retained facts (retained: %s)", async retained => {
  const team = setup();
  const evidence = { ...snapshot, pages: [{ id: "p" }], context: { ...snapshot.context, pages: 1 } };
  const next = await reviewCycle({ team, cycles: [], outcomes: [] }, evidence, "revision", vi.fn(), async ({ messages }) => {
    if (!JSON.parse(String(messages![1].content)).specialistInterpretations) return { notes: "Independent", findings: [] };
    const { strategy } = hold(1);
    const [first] = strategy.decisions;
    return { notes: "Revised", opportunities: [{ title: "Test", case: "Evidence", change: "Experiment",
      observation: "Weekend enquiries", ownerRole: "Confirm availability",
      measure: "Bookings", uncertainty: "Capacity", sources: ["pages:p"] }], strategy: { ...strategy, decisions: [
      { ...first, disposition: "change", dependsOn: retained ? ["F1"] : ["F2"], proposalIndex: 0 },
      { ...first, id: "O2", dependsOn: [] },
    ] } };
  });
  const view = strategyView(next, scope);
  expect(view.questions).toHaveLength(retained ? 1 : 0);
  if (retained) expect(view.questions[0].requests.map(r => r.opportunityRevision)).toEqual([2, 2]);
  expect(receiveFact(next.team, scope, "E1", event("E1"))).toBe(retained ? "accepted" : "retained_stale");
  expect(next.team.reviews.map(r => [r.opportunity, r.revision])).toEqual(retained ? [["O1", 2]] : []);
  expect(next.team.planRevision).toBe(1);
});

it("records a shared answer once while reconsidering both linked proposals", async () => {
  const team = newTeam(scope, 1, []);
  const infer = vi.fn(async ({ messages }) => {
    const input = JSON.parse(messages[1].content);
    if (!input.specialistInterpretations) return { notes: "Independent", findings: [] };
    const revision = input.context.team.recommendations[0]?.revision ?? 0;
    const { strategy, ...response } = hold(revision);
    const decisions = ["O1", "O2"].map(id => ({ ...strategy.decisions[0], id }));
    const questions = revision ? [] : decisions.map(({ id }) => ({ ...q, opportunity: id }));
    return { ...response, strategy: { ...strategy, decisions, questions } };
  });
  const first = await reviewCycle({ team, cycles: [], outcomes: [] }, snapshot, "first", vi.fn(), infer);
  expect(first.team.questions).toHaveLength(1);
  const store = historyStore(root, scope);
  store.commit(0, first);
  for (const result of ["accepted", "replay"])
    expect(await reconsider(store, scope, "E1", event("E1"), snapshot, vi.fn(), infer)).toBe(result);
  const history = store.load().history!;
  expect(history.team.reviews.map(r => [r.opportunity, r.state])).toEqual([["O1", "reviewed"], ["O2", "reviewed"]]);
  expect(history.cycles.map(c => c.reviewedEvents)).toEqual([[], ["E1"]]);
  expect(history.team.planRevision).toBe(1);
});

it("corrects a bad specialist reference once and retains unanswered dependencies on the successor", async () => {
  const team = setup();
  const report = { notes: "Investigation", findings: [] };
  const infer = vi.fn().mockResolvedValueOnce({ ...report, questions: [{ ...q, opportunityRevision: 7 }] })
    .mockResolvedValueOnce({ ...report, questions: [q] })
    .mockImplementation(async ({ messages }) => {
      if (!JSON.parse(messages[1].content).specialistInterpretations) return report;
      const result = hold(1);
      result.strategy.decisions.push({ ...result.strategy.decisions[0], id: "O2", dependsOn: [] });
      return result;
    });
  const next = await reviewCycle({ team, cycles: [], outcomes: [] }, snapshot, "monthly", vi.fn(), infer);
  expect(infer).toHaveBeenCalledTimes(10);
  expect(next.team.questions).toHaveLength(1);
  expect(needsReview(next.team, next.team.recommendations[0])).toBe(true);
  expect(needsReview(next.team, next.team.recommendations[1])).toBe(false);
  expect(receiveFact(next.team, scope, "E1", event("E1"))).toBe("accepted");
  expect(next.team.reviews).toMatchObject([{ opportunity: "O1", revision: 2 }]);
  expect(team.questions[0].requests).toHaveLength(2);
});

function measurement() {
  const target = { assignment: "A", opportunity: "O1", recommendationRevision: 1,
    destination: "D", destinationRevision: "1", action: "deliver", artifactRevision: "v1" };
  const day = (n: number) => `2026-12-${String(n).padStart(2, "0")}T00:00:00Z`;
  const scoped = <T,>(data: T) => ({ scope: { business: "B1", project: "P1", site: "S1" }, data });
  const raw = {
    baseline: scoped({ target, metric: "bookings", unit: "count", recordedAt: day(9),
      decisionCriteria: "Review", comparisonLimits: "Seasonality", before: { start: day(1), end: day(8), value: 2, source: "register" } }),
    approval: scoped({ target, owner: scope.owner, id: "grant", at: day(9), expires: day(11) }),
    delivery: scoped({ target, approvalId: "grant", attempt: "1", receipt: "receipt", deliveredAt: day(10), verifiedAt: day(11), verification: "readback" }),
    observation: scoped({ after: { start: day(12), end: day(19), source: "register", value: 4 }, attributionLimits: "No control" }),
  };
  return { raw, day, target };
}

it("observes comparable mature windows only after exact approval and verified delivery", () => {
  const { raw, day, target } = measurement();
  const now = new Date(day(20));
  expect(commercialObservation(scope, raw, now)).toMatchObject({ difference: 2, causalAttribution: "unestablished" });
  expect(() => commercialObservation(scope, raw, new Date(day(18)))).toThrow();
  expect(() => commercialObservation(f.control, raw, now)).toThrow();
  expect(() => commercialObservation(scope, { ...raw, delivery: undefined }, now)).toThrow();
  raw.delivery.data.target = { ...target, destinationRevision: "2" };
  expect(() => commercialObservation(scope, raw, now)).toThrow();
});

it("returns a verified observation once to every role in the next eligible cycle", async () => {
  const { raw, day } = measurement();
  const now = new Date(day(20));
  const initial = { team: newTeam(scope, 1, []), cycles: [], outcomes: [] };
  expect(() => observe(initial, raw, now)).toThrow("Unknown strategy revision");
  const proposal = { title: "Test", case: "Evidence", change: "Experiment",
    observation: "Weekend enquiries", ownerRole: "No input needed",
    measure: "Bookings", uncertainty: "No control", sources: ["pages:p"] };
  const evidence = { ...snapshot, pages: [{ id: "p" }], context: { ...snapshot.context, pages: 1 } };
  const first = await reviewCycle(initial, evidence, "first", vi.fn(), async ({ messages }) => {
    if (!JSON.parse(messages![1].content as string).specialistInterpretations) return { notes: "Evidence", findings: [] };
    return { ...hold(0), opportunities: [proposal], strategy: { ...hold(0).strategy, decisions: [
      { ...hold(0).strategy.decisions[0], disposition: "change", dependsOn: [], proposalIndex: 0 },
    ] } };
  });
  observe(first, raw, now);
  observe(first, raw, now);
  const changed = structuredClone(raw);
  changed.observation.data.after.value++;
  expect(() => observe(first, changed, now)).toThrow("Observation conflict");
  await expect(reviewCycle(first, evidence, "early", vi.fn())).rejects.toThrow("cutoff");
  const infer = vi.fn(async ({ messages }) => {
    const input = JSON.parse(messages[1].content);
    expect(input.context.outcomes).toMatchObject([{ difference: 2, causalAttribution: "unestablished" }]);
    return input.specialistInterpretations ? hold(1) : { notes: "Evidence", findings: [] };
  });
  await reviewCycle(first, { ...evidence, context: { ...evidence.context, cutoff: day(20) } }, "next", vi.fn(), infer);
  expect(infer).toHaveBeenCalledTimes(9);
  const earlier = await reviewCycle({ ...first, outcomes: [] },
    { ...evidence, context: { ...evidence.context, cutoff: day(8) } }, "superseded", vi.fn(),
    async ({ messages }) => JSON.parse(String(messages![1].content)).specialistInterpretations
      ? hold(1) : { notes: "Evidence", findings: [] });
  expect(() => observe(earlier, raw, now)).toThrow("strategy revision");
});

it("isolates simultaneous specialist questions and resumes only the corresponding inventory by URL", async () => {
  const app = marketingRuntime(root, scope, vi.fn(), async ({ messages }) => {
    const input = JSON.parse(String(messages![1].content));
    const rev = input.context.team.recommendations[0].revision;
    if (input.specialistInterpretations) {
      expect(input.context.team.questions).toHaveLength(1);
      return hold(rev);
    }
    const first = String(messages![0].content).startsWith(specialistJobs.competition);
    expect(input.resumeAfterUrl).toBe(first && rev === 2 ? "https://example.test/a" : undefined);
    if (rev === 1) expect(input.context.team.questions).toEqual([]);
    return { notes: "Independent", findings: [], ...(first && rev === 1 && { questions: [q], resumeAfterPageId: "old" }) };
  });
  app.initialize(0, [{ id: "O1", revision: 1, dependsOn: ["F1"], reasoning: "Capacity" }]);
  for (const id of ["old", "new"]) await app.run(id, { ...snapshot,
    pages: [{ id, url: "https://example.test/a" }], context: { ...snapshot.context, pages: 1, inventoryVersion: 1 } });
});

it("runs a dated team through persistent questions, scoped feedback, failure and recovery", async () => {
  const input = { ...snapshot, pages: [{ id: "p" }], context: { ...snapshot.context, pages: 1 } };
  const infer = vi.fn(async ({ messages }) => {
    const { context, specialistInterpretations } = JSON.parse(messages[1].content);
    if (!specialistInterpretations) return { notes: "Independent", findings: [] };
    const revision = context.team.recommendations[0]?.revision ?? 0;
    if (revision) return hold(revision);
    const initial = hold(0);
    return { ...initial, opportunities: [{ title: "Test", case: "Evidence", change: "Experiment",
      observation: "Weekend enquiries", ownerRole: "Confirm availability",
      measure: "Bookings", uncertainty: "Capacity", sources: ["pages:p"] }],
      strategy: { ...initial.strategy, questions: [q], decisions: [
        { ...initial.strategy.decisions[0], disposition: "change", proposalIndex: 0 },
      ] } };
  });
  const app = () => marketingRuntime(root, scope, vi.fn(), infer);
  app().initialize(0, []);
  expect(await app().run("first", input)).toBe("reviewed");
  expect(await app().run("first", input)).toBe("replay");
  expect(infer).toHaveBeenCalledTimes(9);
  await expect(app().run("first", snapshot)).rejects.toThrow("conflicting");
  expect(app().read()).toMatchObject({ status: "reviewed", thisMonth: [], questions: [{ requests: [q] }],
    items: [{ status: "conditional", proposal: { sources: ["pages:p"] } }] });
  expect(() => app().projectPlan(scope, { revision: 1, previousRevision: 0, opportunity: "O1",
    recommendationRevision: 1, proposalIndex: 0, objective: "Demand", metric: "bookings", unit: "count" }))
    .toThrow("Stale");
  const foreign = { ...input, context: { ...input.context, brief: { ...input.context.brief, siteId: f.siblingSite } } };
  await expect(app().reply("E1", event("E1"), foreign)).rejects.toThrow();
  expect(historyStore(root, scope).load().history!.team.events).toEqual([]);
  infer.mockRejectedValueOnce(Error("offline"));
  await expect(app().reply("E1", event("E1"), input)).rejects.toThrow("offline");
  expect(app().read()).toMatchObject({ status: "pending", items: [{ status: "pending", proposal: null }] });
  expect(await app().reply("E1", event("E1"), input)).toBe("replay");
  expect(app().read()).toMatchObject({ planRevision: 0, questions: [], items: [{ status: "hold", revision: 2, proposal: null }] });
  expect(app().evidence("O1", 1, input)).toMatchObject({ originals: { "pages:p": { id: "p" } } });
  expect(app().evidence("O1", 2, input)).toMatchObject({ proposal: null, originals: {} });
  expect(() => app().evidence("O1", 1, { ...input, pages: [{ id: "p", text: "changed" }] })).toThrow("Unmatched");
  await expect(app().run("foreign", { ...input, context: { ...input.context,
    priorReviews: [{ ...foreign.context.brief, cutoff: input.context.cutoff }] } })).rejects.toThrow();
  infer.mockRejectedValueOnce(Error("offline"));
  await expect(app().run("second", input)).rejects.toThrow("offline");
  expect(app().read()).toMatchObject({ status: "failed", items: [{ status: "stale" }] });
  expect(await app().run("second", input)).toBe("reviewed");
  expect(app().read()).toMatchObject({ status: "reviewed", items: [{ status: "hold", revision: 3 }] });
  expect(() => strategyView(historyStore(root, scope).load().history!, f.control)).toThrow("scope");
});

it("persists a trusted plan separately from delivery and returns observed results after restart", async () => {
  const { raw, day } = measurement();
  const now = new Date(day(20));
  const infer = vi.fn(async ({ messages }) => {
    const { context, specialistInterpretations } = JSON.parse(messages[1].content);
    if (context.team.planRevision === 1) {
      expect(context.acceptedPlans).toEqual([plan]);
      expect(context.outcomes).toMatchObject([{ difference: 2, causalAttribution: "unestablished" }]);
    }
    if (!specialistInterpretations) return { notes: "Independent", findings: [] };
    if (context.team.planRevision === 1) {
      const result = hold(1);
      result.strategy.decisions.push({ ...result.strategy.decisions[0], id: "O2", dependsOn: [] });
      return result;
    }
    const base = hold(0);
    const ids = ["O1", "O2"];
    return { ...base, opportunities: ids.map(title => ({ title, case: "Evidence", change: "Experiment",
      observation: "Weekend enquiries", ownerRole: "No input needed",
      measure: "Bookings", uncertainty: "No control", sources: ["pages:p"] })),
      strategy: { ...base.strategy, decisions: ids.map((id, proposalIndex) => ({ ...base.strategy.decisions[0],
        id, disposition: "change", dependsOn: [], proposalIndex })) } };
  });
  const app = () => marketingRuntime(root, scope, vi.fn(), infer);
  const input = { ...snapshot, pages: [{ id: "p" }], context: { ...snapshot.context, pages: 1 } };
  const plan = { revision: 1, previousRevision: 0, opportunity: "O1", recommendationRevision: 1,
    proposalIndex: 0, objective: "Demand", metric: "bookings", unit: "count" };
  app().initialize(0, []);
  await app().run("initial", input);
  expect(() => app().measure(raw, now)).toThrow("Missing accepted plan");
  expect(() => app().projectPlan(f.control, plan)).toThrow("scope");
  expect(app().projectPlan(scope, plan)).toBe("recorded");
  expect(app().projectPlan(scope, plan)).toBe("replay");
  expect(app().read()).toMatchObject({ outcomes: [], acceptedPlans: [plan], items: [
    { status: "accepted", proposal: null }, { status: "stale", proposal: null },
  ] });
  expect(() => app().projectPlan(scope, { ...plan, previousRevision: 1, revision: 2,
    opportunity: "O2", proposalIndex: 1 })).toThrow("Stale");
  const wrong = structuredClone(raw);
  wrong.baseline.data.metric = "sales";
  expect(() => app().measure(wrong, now)).toThrow("measure");
  expect(app().measure(raw, now)).toBe("recorded");
  await app().run("followup", { ...input, context: { ...input.context, cutoff: day(20) } });
  expect(app().measure(raw, now)).toBe("replay");
  expect(app().read()).toMatchObject({ items: [{ status: "hold", proposal: null }, { status: "hold", proposal: null }],
    acceptedPlans: [plan], outcomes: [{ difference: 2 }] });
  expect(infer).toHaveBeenCalledTimes(18);
});
